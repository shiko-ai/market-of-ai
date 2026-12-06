import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import {
  HARNESS_STEER_REASONS, conflict, invalidArgument, timeoutError, unavailable,
  type HarnessHistoryOptions, type HarnessNativeCommand, type HarnessReadHistoryOptions, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionMetrics, type HarnessSessionStatus, type HarnessSteerOptions, type HarnessSteerResult,
  type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import {
  acpCommandsUpdate, buildSessionMetrics, extractAcpPromptUsage, extractAcpUsageUpdate, isConfiguredAcpMcpPermission,
  mergeSessionMetrics, type AcpUsageUpdate,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, DSH_TARGET_ID } from "./shared.js";
import type { DshAcpConnection } from "./connection.js";
import { findDshSessionFile, readDshHistory } from "./history.js";
import { DshAcpTurn } from "./transcript.js";
import { completedDshTurn } from "./turn-evidence.js";
import { readDshLogAppend, readDshLogBaseline } from "./turn-log.js";

const METRICS_THROTTLE_MS = 500;

function stripSpeed(metrics: HarnessSessionMetrics | undefined): HarnessSessionMetrics | undefined {
  if (!metrics || (metrics.tokensPerSec === undefined && metrics.speedBasis === undefined)) return metrics;
  const { tokensPerSec: _t, speedBasis: _b, ...rest } = metrics;
  return rest.model !== undefined || rest.contextUsedTokens !== undefined || rest.contextWindowTokens !== undefined ? rest : undefined;
}

type Turn = {
  messageId: string;
  stream: DshAcpTurn;
  response?: Promise<Record<string, unknown>>;
  collecting: boolean;
  usage: Record<string, unknown>[];
  tools: Record<string, unknown>[];
  permissionDenied: boolean;
  cancellation?: Promise<void>;
  firstDeltaAt?: number;
  lastDeltaAt?: number;
  sawUsageUpdate?: boolean;
  sawTool?: boolean;
};

const prompt = (text: string) => [{ type: "text", text }];
const completeStops = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);

function extractServedModel(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && typeof parsed[1] === "string" && parsed[1].trim()) {
      return parsed[1].trim();
    }
  } catch {
    // Fall back to plain or provider/model string.
  }
  const slash = raw.indexOf("/");
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

export class DshAcpSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = DSH_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly toolCallNames = new Map<string, string>();
  private activeTurn?: Turn;
  private closing?: Promise<void>;
  private servedModel?: string;
  private nativeContextWindow?: number;
  private lastMetrics?: HarnessSessionMetrics;
  private lastMetricsEmitAt = 0;
  private metricsDirty = false;
  private metricsTimer?: NodeJS.Timeout;
  private metricsPendingMessageId?: string;
  private commands?: readonly HarnessNativeCommand[];

  constructor(
    private readonly connection: DshAcpConnection,
    readonly nativeSessionId: string,
    private readonly historyOptions: HarnessReadHistoryOptions,
    configOptions: unknown,
    configuredMcpServers: ReadonlySet<string> = new Set(),
    initialUsage?: AcpUsageUpdate,
    initialCommands?: readonly HarnessNativeCommand[],
  ) {
    this.commands = initialCommands;
    this.updateModel(configOptions);
    if (initialUsage) {
      if (initialUsage.contextWindowTokens !== undefined) this.nativeContextWindow = initialUsage.contextWindowTokens;
      this.lastMetrics = buildSessionMetrics({ model: this.servedModel, ...initialUsage });
    }
    connection.peer.onNotification("session/update", (params) => {
      if (params.sessionId !== this.nativeSessionId) return;
      const update = asRecord(params.update);
      if (!update) return;
      const commands = acpCommandsUpdate(update);
      if (commands) {
        this.commands = commands;
        this.emit({ type: "commands", commands });
        return;
      }
      const turn = this.activeTurn?.collecting ? this.activeTurn : undefined;
      if (update.sessionUpdate === "config_option_update") this.updateModel(update.configOptions);
      if (update.sessionUpdate === "usage_update") {
        if (turn && update.used != null) turn.usage.push(update);
        const extracted = extractAcpUsageUpdate(update);
        if (extracted) {
          if (turn) turn.sawUsageUpdate = true;
          if (extracted.contextWindowTokens !== undefined) this.nativeContextWindow = extracted.contextWindowTokens;
          const window = extracted.contextWindowTokens ?? this.nativeContextWindow;
          const patch = buildSessionMetrics({
            model: this.servedModel,
            ...extracted,
            contextWindowTokens: window,
          });
          this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, window !== undefined ? "native" : "static");
          this.scheduleMetricsEmit(this.activeTurn?.messageId);
        }
        return;
      }
      if ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") && turn) {
        const content = asRecord(update.content);
        if (content?.type === "text" && typeof content.text === "string" && content.text) {
          const now = Date.now();
          if (turn.firstDeltaAt === undefined) turn.firstDeltaAt = now;
          turn.lastDeltaAt = now;
        }
      }
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        if (turn) {
          turn.sawTool = true;
          turn.tools.push({
            sessionUpdate: update.sessionUpdate, toolCallId: update.toolCallId, status: update.status,
            name: update.name, _meta: { toolName: asRecord(update._meta)?.toolName },
          });
        }
        const callId = asString(update.toolCallId);
        const meta = asRecord(update._meta);
        const name = asString(update.name) ?? asString(meta?.toolName) ?? asString(update.title);
        if (callId && name) this.toolCallNames.set(callId, name);
      }
      turn?.stream.update(update);
    });
    connection.peer.onRequest("session/request_permission", (params) => {
      const options = Array.isArray(params.options) ? params.options.map(asRecord) : [];
      const callId = asString(asRecord(params.toolCall)?.toolCallId);
      const trackedName = callId ? this.toolCallNames.get(callId) : undefined;
      const allowed = isConfiguredAcpMcpPermission(params, configuredMcpServers, trackedName);
      const choice = options.find((option) => option?.kind === (allowed ? "allow_once" : "reject_once"));
      const optionId = asString(choice?.optionId);
      if ((!allowed || !optionId) && this.activeTurn?.collecting &&
          (params.sessionId == null || params.sessionId === this.nativeSessionId)) {
        this.activeTurn.permissionDenied = true;
      }
      if (!allowed) {
        this.emit({
          type: "notice",
          messageId: this.activeTurn?.messageId,
          level: "warn",
          text: "DeepSeek Harness requested a tool permission that could not be approved in this session.",
        });
      }
      return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
    });
    connection.peer.onClose((error) => {
      this.flushMetrics();
      this.emit({
        type: "session-closed",
        reason: this.closing ? undefined : error?.message ?? "DeepSeek Harness ACP disconnected.",
      });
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

  private scheduleMetricsEmit(messageId?: string): void {
    if (!this.lastMetrics) return;
    this.metricsDirty = true;
    this.metricsPendingMessageId = messageId;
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

  private updateModel(options: unknown) {
    if (!Array.isArray(options)) return;
    const raw = asString(options.map(asRecord).find((option) => option?.id === "model")?.currentValue);
    if (!raw) return;
    const next = extractServedModel(raw);
    if (next === this.servedModel) return;
    const switched = this.servedModel !== undefined;
    this.servedModel = next;
    this.nativeContextWindow = undefined;
    if (switched && this.lastMetrics) {
      this.clearMetricsThrottle();
      this.lastMetricsEmitAt = 0;
      this.lastMetrics = { model: next, updatedAt: new Date().toISOString() };
      this.emit({ type: "metrics", messageId: this.activeTurn?.messageId, metrics: this.lastMetrics });
    }
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.connection.peer.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId, ...(this.lastMetrics && { metrics: this.lastMetrics }),
      ...(this.commands && { availableCommands: this.commands }) };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("DeepSeek Harness session already has an active turn.");
    if (this.closing || this.connection.peer.isClosed) throw unavailable("DeepSeek Harness session is closed.");

    const messageId = options.messageId ?? randomUUID();
    const stream = new DshAcpTurn(messageId, (event) => this.emit(event));
    const turn: Turn = {
      messageId,
      stream,
      collecting: false,
      usage: [],
      tools: [],
      permissionDenied: false,
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.emit({ type: "turn-started", messageId });
      const submitted = text.trim();
      const before = await readDshLogBaseline(this.historyOptions).catch(() => undefined);
      let response: Record<string, unknown> | null = { stopReason: "cancelled" };
      if (!(turn.cancellation || options.signal?.aborted || this.closing || this.connection.peer.isClosed)) {
        turn.collecting = true;
        turn.response = this.connection.peer.call("session/prompt", {
          sessionId: this.nativeSessionId,
          prompt: prompt(submitted),
        }, 900_000);
        response = asRecord(await turn.response);
        turn.collecting = false;
      }
      const reason = asString(response?.stopReason);
      const error = reason === "cancelled"
        ? "Turn interrupted."
        : !reason || !completeStops.has(reason)
          ? "DeepSeek Harness did not report a completed turn."
          : undefined;
      if (!error) {
        const promptUsage = extractAcpPromptUsage(response);
        let patch: HarnessSessionMetrics | undefined;
        if (promptUsage) {
          if (promptUsage.contextWindowTokens !== undefined) this.nativeContextWindow = promptUsage.contextWindowTokens;
          const singleStep = !turn.sawTool;
          const durationMs = singleStep && turn.firstDeltaAt !== undefined && turn.lastDeltaAt !== undefined && turn.lastDeltaAt > turn.firstDeltaAt
            ? turn.lastDeltaAt - turn.firstDeltaAt
            : undefined;
          const useInputForContext = !turn.sawUsageUpdate && singleStep;
          const window = promptUsage.contextWindowTokens ?? this.nativeContextWindow;
          patch = buildSessionMetrics({
            model: this.servedModel,
            contextUsedTokens: promptUsage.contextUsedTokens,
            ...(useInputForContext ? {
              inputTokens: promptUsage.inputTokens,
              cacheReadTokens: promptUsage.cacheReadTokens,
              cacheWriteTokens: promptUsage.cacheWriteTokens,
              cacheAccounting: promptUsage.cacheAccounting,
            } : {}),
            contextWindowTokens: window,
            outputTokens: promptUsage.outputTokens,
            reasoningTokens: promptUsage.reasoningTokens,
            reasoningAccounting: promptUsage.reasoningAccounting,
            durationMs,
            speedBasis: durationMs !== undefined ? "stream" : undefined,
          });
          this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, window !== undefined ? "native" : "static");
        }
        if (patch?.tokensPerSec === undefined) this.lastMetrics = stripSpeed(this.lastMetrics);
        this.clearMetricsThrottle();
      } else {
        this.flushMetrics();
      }
      const appended = !error && before !== undefined
        ? await readDshLogAppend(this.historyOptions, before).catch(() => undefined)
        : undefined;
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: !error,
        text: stream.text.join("") || undefined,
        servedModel: this.servedModel,
        ...(error ? { error } : this.lastMetrics ? { metrics: this.lastMetrics } : {}),
        ...(appended ? completedDshTurn(appended, submitted, turn) : {}),
      };
      this.emit(error ? { type: "turn-failed", messageId, error } : { type: "turn-completed", result });
      return result;
    } catch (error) {
      this.flushMetrics();
      this.emit({ type: "turn-failed", messageId, error: error instanceof Error ? error.message : String(error) });
      if ((error as { code?: string })?.code === "TIMEOUT") await this.connection.stop();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.activeTurn = undefined;
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (!this.activeTurn || this.activeTurn.cancellation || this.closing || this.connection.peer.isClosed) {
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED };
    }
    return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
  }

  async interrupt() {
    const turn = this.activeTurn;
    if (!turn || this.closing || this.connection.peer.isClosed) return;
    return turn.cancellation ??= this.cancelTurn(turn);
  }

  private async cancelTurn(turn: Turn) {
    if (!turn.response || !turn.collecting) return;
    this.connection.peer.notify("session/cancel", { sessionId: this.nativeSessionId });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        turn.response.catch(() => undefined),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeoutError("DeepSeek Harness did not acknowledge the interruption.")), 5_000);
          timer.unref();
        }),
      ]);
    } catch (error) {
      await this.connection.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async fileSize(): Promise<number | null> {
    if (this.closing || this.connection.peer.isClosed) return null;
    try {
      const file = await findDshSessionFile(this.historyOptions.environment, this.nativeSessionId);
      if (!file) return null;
      const info = await lstat(file);
      return info.isFile() ? info.size : null;
    } catch {
      return null;
    }
  }

  history(options: HarnessHistoryOptions = {}) {
    return readDshHistory({ ...this.historyOptions, ...options, nativeSessionId: this.nativeSessionId });
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close() {
    return this.closing ??= this.closeConnection();
  }

  private async closeConnection() {
    const { peer, closeSession, stop } = this.connection;
    try {
      if (!peer.isClosed && closeSession) {
        await peer.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
      }
    } catch {
      // Always release the owned process and temp patch file.
    } finally {
      await stop();
    }
  }

  private emit(event: HarnessTurnEvent) {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* A subscriber cannot break the session. */ }
    }
  }
}
