import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  HARNESS_STEER_REASONS,
  conflict,
  invalidArgument,
  isVortexError,
  unavailable,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessMessage,
  type HarnessQuotaUpdate,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionMetrics,
  type HarnessSessionStatus,
  type HarnessSteerOptions,
  type HarnessSteerResult,
  type HarnessTurnEvent,
  type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { checkNativeSessionId } from "@vortex-of-ai/ai-tide-core/adapter";
import { ANTIGRAVITY_TARGET_ID } from "./location.js";
import {
  desktopDeliveryInterrupted, desktopDeliveryTimeout, desktopDeliveryUnconfirmed, desktopDisconnected,
  desktopNotConnected, desktopNotSubmitted, desktopTimeout,
} from "./desktop-errors.js";
import { BlockingQuestionWatchdog, QUESTION_TOOL_WARN_DELAY_MS } from "./question-watch.js";
import { desktopQuotaExhausted, quotaUpdateFromError } from "./quota.js";
import {
  extractAntigravityMetrics, hasCompletedTranscriptReply, matchesTranscriptPayload, mergeAntigravityMetrics, parseAntigravityTranscript,
  readAsyncCallbackTurns, readTranscriptHistory, transcriptEndOffsetSync, transcriptFile,
  type AntigravityTurnInput, type AsyncCallbackTurn, type PendingToolCall, type TranscriptRange, type TranscriptTurnScope,
} from "./transcript-file.js";

const METRICS_THROTTLE_MS = 500;
const STEER_CONFIRMATION_MS = 45_000;
const STEER_LATE_CONFIRMATION_MS = 180_000;
const STEER_IDLE_GRACE_MS = 4_000;
const STEER_PROBE_TIMEOUT_MS = 1_000;
const MAX_LATE_STEER_WATCHERS = 4;
const IDLE_SETTLE_MAX_ATTEMPTS = 24;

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
import type { AntigravityBridgeHost } from "./bridge-host.js";
import type { StdioMcpProxy } from "./mcp-proxy.js";

function composePayload(trimmed: string, pending?: string): string {
  return pending ? `[System Instructions]\n${pending}\n\n${trimmed}` : trimmed;
}

type TranscriptCursor = { offset: number; full?: boolean };

export class AntigravityDesktopSession implements HarnessSession {
  readonly id: string;
  readonly targetId = ANTIGRAVITY_TARGET_ID;
  private _nativeSessionId: string | null;
  private transcriptPaths?: { id: string; full: string; compact: string };

  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly quotaListeners = new Set<(quota: HarnessQuotaUpdate) => void>();
  private readonly nativeListeners = new Set<(nativeSessionId: string) => void>();
  private pendingSystemPrompt?: string;
  private activeTurnSteers?: Set<string>;
  private lastMetrics?: HarnessSessionMetrics;
  private lastMetricsEmitAt = 0;
  private metricsDirty = false;
  private metricsTimer?: NodeJS.Timeout;
  private metricsPendingMessageId?: string;
  private activeQuestionWatch?: BlockingQuestionWatchdog;
  private readonly steerAbort = new AbortController();
  private readonly activeSteerWatchers = new Set<Promise<void>>();
  private lastSyncedFile?: string;
  private lastSyncedOffset = 0;
  private idleWatcher?: FSWatcher;
  private idleWatchedDir?: string;
  private idleDebounceTimer?: NodeJS.Timeout;
  private idleSettleTimer?: NodeJS.Timeout;
  private idleSettleAttempts = 0;
  private idleScanPromise?: Promise<void>;
  private idleRescanRequested = false;
  private readonly emittedAsyncReplyIds = new Set<string>();
  private closed = false;

  constructor(
    private readonly host: AntigravityBridgeHost,
    nativeSessionId: string | null,
    private readonly createSpec: { projectId?: string; model?: string; title?: string } | undefined,
    private readonly mcpProxy: StdioMcpProxy | undefined,
    private readonly pollIntervalMs: number,
    systemPrompt?: string,
    private readonly transcriptDir?: string,
    private readonly questionWarnDelayMs = QUESTION_TOOL_WARN_DELAY_MS,
    private readonly steerConfirmationMs = STEER_CONFIRMATION_MS,
    private readonly steerLateConfirmationMs = STEER_LATE_CONFIRMATION_MS,
  ) {
    this.id = `antigravity-${randomUUID()}`;
    this._nativeSessionId = nativeSessionId;
    this.pendingSystemPrompt = systemPrompt?.trim() || undefined;
    if (this._nativeSessionId) this.ensureIdleWatch(true);
  }

  get nativeSessionId(): string | null {
    return this._nativeSessionId;
  }

  private async runState(conversationId: string, timeoutMs?: number): Promise<string | undefined> {
    const conv = await this.host.callBridge<{ state?: { runState?: string } } | null>("conversation.get", { conversationId }, timeoutMs);
    return conv?.state?.runState;
  }

  private async observeRunState(conversationId: string) {
    try {
      return { state: await this.runState(conversationId) };
    } catch (error) {
      const disconnected = !this.host.connected;
      const reason = disconnected || (isVortexError(error) && error.message === desktopDisconnected)
        ? desktopDisconnected : desktopTimeout;
      return { disconnected, reason };
    }
  }

  private async transcriptCursor(conversationId: string): Promise<TranscriptCursor> {
    const result = await this.host.callBridge<{ content?: string; size?: number; full?: boolean }>("conversation.transcript", {
      conversationId,
      dataDir: this.transcriptDir,
      statOnly: true,
    });
    return { offset: typeof result.size === "number" ? result.size : Buffer.byteLength(result.content ?? "", "utf8"), full: result.full };
  }

  private async readTranscript(
    conversationId: string, offset: number, cursor: TranscriptCursor,
    { scope, timeoutMs }: { scope?: TranscriptTurnScope; timeoutMs?: number } = {},
  ) {
    const result = await this.host.callBridge<TranscriptRange & { full?: boolean }>(
      "conversation.transcript",
      { conversationId, dataDir: this.transcriptDir, offset, full: cursor.full,
        ...(scope && { turnInput: scope.input, turnPayload: scope.payload, turnInputSeen: scope.inputSeen,
          ...(scope.steerPayloads?.length && { turnSteerPayloads: scope.steerPayloads }) }) },
      timeoutMs,
    );
    cursor.full ??= result.full;
    return result;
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
    const messageId = this.metricsPendingMessageId;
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

  async status(): Promise<HarnessSessionStatus> {
    const nativeSessionId = this._nativeSessionId;
    const metrics = this.lastMetrics ? { metrics: this.lastMetrics } : {};
    if (this.closed) return { state: "exited", nativeSessionId, ...metrics };
    if (!this.host.connected) return { state: "unknown", nativeSessionId, reason: desktopDisconnected, ...metrics };
    if (!nativeSessionId) return { state: this.activeTurnSteers ? "running" : "idle", nativeSessionId, ...metrics };
    const { state, disconnected, reason } = await this.observeRunState(nativeSessionId);
    if (state === "RUN_STATE_RUNNING" || state === "RUN_STATE_CANCELLING" || (reason && !disconnected && this.activeTurnSteers)) {
      return { state: "running", nativeSessionId, ...metrics };
    }
    if (state === "RUN_STATE_IDLE") return { state: "idle", nativeSessionId, ...metrics };
    return { state: "unknown", nativeSessionId, reason: reason ?? desktopTimeout, ...metrics };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    if (this.closed) throw unavailable(desktopDisconnected, { code: "NOT_SENT" });
    if (!this.host.connected) throw unavailable(desktopNotConnected, { code: "NOT_SENT" });
    if (this.activeTurnSteers) throw conflict("Antigravity Desktop session already has an active turn.");

    const messageId = options.messageId ?? randomUUID();
    const activeTurnSteers = this.activeTurnSteers = new Set<string>();
    this.pauseIdleTimers();
    let syncedCursor: { file: string; offset: number } | undefined;
    const prevMetrics = this.lastMetrics;
    let turnQuota: HarnessQuotaUpdate | undefined;
    let turnModel: string | undefined;
    const observeError = (row: Record<string, unknown>, recentModel?: string) => {
      const model = (typeof row.model === "string" && row.model.trim()) || recentModel;
      turnModel = model || turnModel;
      turnQuota ??= quotaUpdateFromError(row, model || this.lastMetrics?.model || this.createSpec?.model);
    };
    const observedAtByStep = new Map<string, number>();
    const questionWatch = new BlockingQuestionWatchdog((event) => this.emit(event), "Antigravity", this.questionWarnDelayMs);
    this.activeQuestionWatch = questionWatch;
    const clearWatch = () => questionWatch.clear();
    options.signal?.addEventListener("abort", clearWatch, { once: true });

    try {
      let cursor: TranscriptCursor = { offset: 0 };
      let conversationId = this._nativeSessionId;
      const input: AntigravityTurnInput = conversationId ? "SYSTEM_MESSAGE" : "USER_INPUT";
      let nativeBaseline: unknown;
      if (conversationId) {
        try {
          cursor = await this.transcriptCursor(conversationId);
        } catch {
          throw unavailable(this.host.connected ? desktopNotSubmitted : desktopDisconnected, { code: "NOT_SENT" });
        }
        nativeBaseline = await this.host.callBridge("conversation.nativeTranscriptCursor", {
          conversationId, dataDir: this.transcriptDir,
        }).catch(() => undefined);
        options.signal?.throwIfAborted();
        if (this.closed) throw unavailable(desktopDisconnected, { code: "NOT_SENT" });
      }
      if (!this.host.connected) throw unavailable(desktopNotConnected, { code: "NOT_SENT" });
      const pendingPrompt = this.pendingSystemPrompt;
      this.pendingSystemPrompt = undefined;
      const payload = composePayload(trimmed, pendingPrompt);
      try {
        if (conversationId) {
          const result = await this.host.callBridge<{ submitted?: boolean } | null>("conversation.send", { conversationId, text: payload });
          if (result?.submitted === false) throw unavailable(desktopNotSubmitted, { code: "NOT_SENT" });
        } else {
          const created = await this.host.callBridge<{ conversationId: string }>("conversation.create", {
            ...(this.createSpec?.projectId ? { projectId: this.createSpec.projectId } : {}),
            ...(this.createSpec?.title ? { title: this.createSpec.title } : {}),
            ...(this.createSpec?.model ? { model: this.createSpec.model } : {}),
            tags: ["shiko"],
            prompt: payload,
          });
          conversationId = created.conversationId;
        }
      } catch (error) {
        this.pendingSystemPrompt ??= pendingPrompt;
        throw error;
      }
      if (!this._nativeSessionId) {
        this._nativeSessionId = conversationId;
        for (const listener of this.nativeListeners) {
          try { listener(conversationId); } catch {}
        }
        if (this.mcpProxy) this.host.registerMcp(conversationId, this.mcpProxy);
      }

      let confirmBy = Date.now() + 15_000;
      let sawRunning = false;
      let sawCancelling = false;
      let idleSince: number | undefined;
      let confirmed = false;
      let inputSeen = false;
      let reachedNextInput = false;
      let completedReply = false;
      let latestReply: HarnessMessage | undefined;
      const lastTextReply = (messages: HarnessMessage[]) =>
        messages.filter(({ role, parts }) => role === "assistant" && parts.some(part => part.type === "text")).at(-1);
      let finalTurnMetrics: HarnessSessionMetrics | undefined;
      const beforeOffset = cursor.offset;
      let streamOffset = beforeOffset;
      const streamed = new Map<string, string>();
      const pending: PendingToolCall[] = [];
      const finishedTools = new Set<string>();
      const readTurn = async (offset: number, inputSeen: boolean) => {
        while (!this.closed) {
          options.signal?.throwIfAborted();
          const steerPayloads = [...activeTurnSteers];
          const range = await this.readTranscript(conversationId, offset, cursor, {
            scope: { input, payload, inputSeen, steerPayloads },
          }).catch(() => undefined);
          // A steer can land after the sidecar received the previous turn scope.
          if (steerPayloads.length === activeTurnSteers.size && steerPayloads.every(text => activeTurnSteers.has(text)))
            return range;
        }
      };
      const stream = (messages: HarnessMessage[], skipTools = false) => {
        for (const { id, role, parts } of messages) {
          if (role !== "assistant") continue;
          for (const [index, part] of parts.entries()) {
            if (skipTools && part.type === "tool") continue;
            const key = `${id}:${index}:${part.type}`;
            const previous = streamed.get(key);
            if (part.type === "text" || part.type === "reasoning") {
              if (part.text === previous || (previous && !part.text.startsWith(previous))) continue;
              streamed.set(key, part.text);
              this.emit({ type: part.type === "text" ? "text-delta" : "reasoning-delta", messageId,
                delta: part.text.slice(previous?.length ?? 0) });
            } else if (part.type === "tool" || part.type === "notice") {
              const revision = JSON.stringify(part);
              if (revision === previous) continue;
              streamed.set(key, revision);
              if (part.type === "tool") {
                const status = part.status ?? "running";
                if (part.callId !== undefined) {
                  if (status === "completed" || status === "error") finishedTools.add(part.callId);
                  else if (finishedTools.has(part.callId)) continue;
                }
                const toolEvent = { ...part, type: "tool-update" as const, status, messageId };
                this.emit(toolEvent);
                if (!this.closed && !options.signal?.aborted) questionWatch.observeToolUpdate(toolEvent);
              } else this.emit({ ...part, messageId });
            }
          }
        }
      };
      while (!this.closed) {
        options.signal?.throwIfAborted();
        await delay(this.pollIntervalMs);
        if (this.closed) break;
        const { state: rs, disconnected } = await this.observeRunState(conversationId);
        if (disconnected) throw unavailable(desktopDisconnected);
        const live = await readTurn(streamOffset, inputSeen);
        if (live?.turnState === "unconfirmed") throw unavailable(desktopDeliveryInterrupted, { code: "DELIVERY_UNCONFIRMED" });
        if (live?.content && !live.turnState) throw unavailable(desktopDeliveryUnconfirmed, { code: "DELIVERY_UNCONFIRMED" });
        if (live?.turnState === "matched") inputSeen = true;
        reachedNextInput ||= live?.turnState === "ended";
        if (live?.truncated) pending.length = 0;
        const responses = parseAntigravityTranscript(live?.content ?? "", live?.truncated ? undefined : pending,
          live?.start ?? streamOffset, false, observeError);
        stream(responses, Boolean(live?.truncated));
        latestReply = lastTextReply(responses) ?? latestReply;
        if (live?.content) {
          completedReply ||= hasCompletedTranscriptReply(live.content);
          const liveMetrics = extractAntigravityMetrics(live.content, { start: live.start ?? streamOffset, observedAtByStep });
          if (liveMetrics) {
            turnModel = liveMetrics.model || turnModel;
            if (live.turnState === "steered") finalTurnMetrics = liveMetrics;
            this.lastMetrics = mergeAntigravityMetrics(this.lastMetrics, liveMetrics);
            this.scheduleMetricsEmit(messageId);
          }
        }
        if (live?.turnState === "steered") {
          reachedNextInput = true;
          confirmed = true;
          if (live.size !== undefined) {
            syncedCursor = { file: transcriptFile(conversationId, this.transcriptDir, cursor.full), offset: live.size };
          }
          break;
        }
        if (live?.size !== undefined) streamOffset = live.size;
        if (rs === "RUN_STATE_RUNNING" || rs === "RUN_STATE_CANCELLING") {
          sawRunning = true;
          if (rs === "RUN_STATE_CANCELLING") sawCancelling = true;
          idleSince = undefined;
          confirmBy = Date.now() + 15_000;
          if (!reachedNextInput) continue;
        }
        if (rs === "RUN_STATE_IDLE") idleSince ??= Date.now();
        if (rs === "RUN_STATE_IDLE" || rs === undefined || reachedNextInput) {
          const appended = await readTurn(beforeOffset, false);
          if (appended?.turnState === "unconfirmed") throw unavailable(desktopDeliveryInterrupted, { code: "DELIVERY_UNCONFIRMED" });
          const steered = appended?.turnState === "steered";
          if (appended?.turnState === "matched" || appended?.turnState === "ended" || steered) {
            reachedNextInput ||= appended.turnState !== "matched";
            const start = appended.start ?? beforeOffset;
            const responses = parseAntigravityTranscript(appended.content, undefined, start, true, observeError);
            stream(responses, appended.truncated);
            latestReply = lastTextReply(responses);
            if (reachedNextInput && !latestReply && !steered && !turnQuota)
              throw unavailable(desktopDeliveryInterrupted, { code: "DELIVERY_UNCONFIRMED" });
            const confirmedWhileIdle = rs === "RUN_STATE_IDLE" && idleSince !== undefined &&
              (latestReply || turnQuota || Date.now() >= confirmBy || (sawRunning && Date.now() - idleSince >= 1_500));
            const appendedCompletedReply = hasCompletedTranscriptReply(appended.content);
            completedReply ||= appendedCompletedReply;
            const confirmedFromTranscript = latestReply && (reachedNextInput || appendedCompletedReply);
            if (steered || confirmedWhileIdle || confirmedFromTranscript) {
              finalTurnMetrics = extractAntigravityMetrics(appended.content, { start, observedAtByStep });
              syncedCursor = { file: transcriptFile(conversationId, this.transcriptDir, cursor.full), offset: appended.size };
              confirmed = true;
              break;
            }
          }
        }
        if (reachedNextInput || Date.now() >= confirmBy) break;
      }
      if (this.closed || (!confirmed && !this.host.connected)) throw unavailable(desktopDisconnected);
      if (!latestReply && turnQuota) throw unavailable(desktopQuotaExhausted, {
        code: "QUOTA_EXHAUSTED", ...(turnQuota.bucket && { bucket: turnQuota.bucket }),
      });
      if (!confirmed) throw unavailable(reachedNextInput ? desktopDeliveryInterrupted : desktopDeliveryTimeout, { code: "DELIVERY_UNCONFIRMED" });

      const evidence = sawCancelling || reachedNextInput ? undefined : await this.host.callBridge<
        Pick<HarnessTurnResult, "observedModel" | "turnUsage" | "toolObservable" | "toolCalls">
      >("conversation.turnEvidence", { conversationId, dataDir: this.transcriptDir, input, payload, baseline: nativeBaseline })
        .catch(() => undefined);
      options.signal?.throwIfAborted();
      if (this.closed) throw unavailable(desktopDisconnected);

      if (finalTurnMetrics) this.lastMetrics = mergeAntigravityMetrics(this.lastMetrics, finalTurnMetrics);
      if (sawCancelling) this.lastMetrics = rollbackSpeed(this.lastMetrics, prevMetrics);
      else if (finalTurnMetrics?.tokensPerSec === undefined) this.lastMetrics = stripSpeed(this.lastMetrics);
      this.clearMetricsThrottle();

      const replyText = latestReply?.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: conversationId,
        accepted: true,
        complete: !turnQuota || completedReply,
        ...(replyText ? { text: replyText } : {}),
        ...(latestReply?.modelId ? { servedModel: latestReply.modelId } : {}),
        ...evidence,
        ...(this.lastMetrics ? { metrics: this.lastMetrics } : {}),
      };
      this.emit({ type: "turn-completed", result });
      if (turnQuota) this.emitQuota(turnQuota);
      return result;
    } catch (error) {
      this.lastMetrics = rollbackSpeed(this.lastMetrics, prevMetrics);
      const quota = turnQuota ?? (!this.closed && !options.signal?.aborted
        ? quotaUpdateFromError(error, turnModel || this.lastMetrics?.model || this.createSpec?.model) : undefined);
      if (quota?.servedModel && quota.servedModel !== this.lastMetrics?.model) {
        this.lastMetrics = mergeAntigravityMetrics(this.lastMetrics, { model: quota.servedModel });
        this.scheduleMetricsEmit(messageId);
      }
      this.flushMetrics();
      if (quota) this.emitQuota(quota);
      const message = error instanceof Error ? error.message : String(error);
      this.emit({ type: "turn-failed", messageId, error: message });
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", clearWatch);
      questionWatch.clear();
      if (this.activeQuestionWatch === questionWatch) this.activeQuestionWatch = undefined;
      this.activeTurnSteers = undefined;
      if (!this.closed && this._nativeSessionId) {
        if (syncedCursor) {
          this.lastSyncedFile = syncedCursor.file;
          this.lastSyncedOffset = syncedCursor.offset;
        }
        this.ensureIdleWatch(!syncedCursor);
        if (syncedCursor) {
          const currentEnd = transcriptEndOffsetSync(syncedCursor.file);
          if (currentEnd !== undefined && currentEnd > syncedCursor.offset) this.scheduleIdleScan();
        }
      }
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    const ended = { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED } as const;
    const unknown = { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN } as const;
    const conversationId = this._nativeSessionId;
    if (!conversationId || this.closed) return ended;
    const notSent = () => unavailable(desktopDisconnected, { code: "NOT_SENT" });
    if (!this.host.connected) throw notSent();

    let state: string | undefined;
    let cursor: TranscriptCursor;
    try {
      state = await this.runState(conversationId);
      if (!this.host.connected) throw notSent();
      if (this.closed || state !== "RUN_STATE_RUNNING") return ended;
      cursor = await this.transcriptCursor(conversationId);
    } catch (error) {
      if (!this.host.connected || (isVortexError(error) && error.code === "UNAVAILABLE")) throw notSent();
      return this.closed ? ended : unknown;
    }
    if (this.closed) return ended;
    if (!this.host.connected) throw notSent();
    options.signal?.throwIfAborted();
    const pending = this.pendingSystemPrompt;
    this.pendingSystemPrompt = undefined;
    const payload = composePayload(trimmed, pending);
    const activeTurnSteers = this.activeTurnSteers;
    const alreadyTracked = activeTurnSteers?.has(payload);
    activeTurnSteers?.add(payload);
    const result = await this.host.callBridge<{ submitted?: boolean } | null>("conversation.send", {
      conversationId,
      text: payload,
    }).catch((error) => {
      this.pendingSystemPrompt ??= pending;
      const quota = quotaUpdateFromError(error, this.lastMetrics?.model || this.createSpec?.model);
      if (quota) this.emitQuota(quota);
      if (isVortexError(error)) {
        if (error.details?.code === "NOT_SENT") {
          if (!alreadyTracked) activeTurnSteers?.delete(payload);
        } else if (error.code === "UNAVAILABLE") {
          throw unavailable(error.message, { deliveryUncertain: true });
        }
      }
      throw error;
    });
    if (result?.submitted !== true) {
      this.pendingSystemPrompt ??= pending;
      return { accepted: false, outcome: "unverified", reason: HARNESS_STEER_REASONS.BRIDGE_UNCONFIRMED };
    }

    let deadline = Date.now() + this.steerConfirmationMs;
    const beforeOffset = cursor.offset;
    const checkConnection = () => {
      if (this.closed || !this.host.connected) throw unavailable(desktopDisconnected, { deliveryUncertain: true });
    };
    const probe = async <T>(read: () => Promise<T>) => {
      checkConnection();
      try {
        const value = await read();
        checkConnection();
        return value;
      } catch (error) {
        checkConnection();
        if (isVortexError(error) && error.code === "TIMEOUT") return;
        if (isVortexError(error) && error.code === "UNAVAILABLE") throw unavailable(error.message, { deliveryUncertain: true });
        throw error;
      }
    };
    const seen = async (timeoutMs: number) => {
      const range = await probe(() => this.readTranscript(conversationId, beforeOffset, cursor, { timeoutMs }));
      return !!range?.content && range.size >= beforeOffset && (range.start ?? beforeOffset) >= beforeOffset
        && parseAntigravityTranscript(range.content, undefined, range.start ?? beforeOffset).some(message =>
          message.role === "user" && message.parts.some(part => part.type === "text" && matchesTranscriptPayload(part.text, payload)));
    };
    const accepted = { accepted: true, mode: "native" } as const;
    while (Date.now() < deadline) {
      options.signal?.throwIfAborted();
      const budget = () => Math.max(1, Math.min(STEER_PROBE_TIMEOUT_MS, deadline - Date.now()));
      if (await seen(budget())) return accepted;
      if (Date.now() < deadline && await probe(() => this.runState(conversationId, budget())) === "RUN_STATE_IDLE")
        deadline = Math.min(deadline, Date.now() + STEER_IDLE_GRACE_MS);
      await delay(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())), undefined, { signal: options.signal });
    }
    options.signal?.throwIfAborted();
    if (await seen(STEER_PROBE_TIMEOUT_MS)) return accepted;
    if (options.messageId && this.activeSteerWatchers.size < MAX_LATE_STEER_WATCHERS) {
      const watcher = this.watchSteer(seen, options.messageId, trimmed);
      this.activeSteerWatchers.add(watcher);
      void watcher.then(() => this.activeSteerWatchers.delete(watcher));
    }
    return { accepted: false, outcome: "unverified", reason: HARNESS_STEER_REASONS.UNVERIFIED };
  }

  private async watchSteer(seen: (timeoutMs: number) => Promise<boolean>, messageId: string, text: string) {
    const { signal } = this.steerAbort, deadline = Date.now() + this.steerLateConfirmationMs;
    try {
      while (Date.now() < deadline && this.host.connected) {
        await delay(Math.min(1_000, this.pollIntervalMs, deadline - Date.now()), undefined, { signal, ref: false });
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        if (await seen(Math.min(STEER_PROBE_TIMEOUT_MS, remaining)) && !signal.aborted && Date.now() <= deadline) {
          this.emit({ type: "notice", level: "info", code: "STEER_ACCEPTED", messageId, text });
          return;
        }
      }
    } catch { /* The confirmation window ends on close or bridge failure. */ }
  }

  async fileSize(): Promise<number | null> {
    const id = this._nativeSessionId;
    if (this.closed || !id) return null;
    if (this.transcriptPaths?.id !== id) {
      this.transcriptPaths = { id, full: transcriptFile(id, this.transcriptDir, true), compact: transcriptFile(id, this.transcriptDir, false) };
    }
    for (const file of [this.transcriptPaths.full, this.transcriptPaths.compact]) {
      const info = await lstat(file).catch(() => undefined);
      if (this.closed || this._nativeSessionId !== id) return null;
      if (info?.isFile()) return info.size;
    }
    return null;
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    if (!this._nativeSessionId) return { messages: [], truncated: false };
    const conversationId = checkNativeSessionId(this._nativeSessionId);
    const page = this.host.connected ? await this.host.callBridge<HarnessHistoryResult>(
      "conversation.history", { conversationId, ...options, dataDir: this.transcriptDir },
    ).catch(() => undefined) : undefined;
    return page ?? readTranscriptHistory(transcriptFile(conversationId, this.transcriptDir), options);
  }

  onNativeSession(listener: (nativeSessionId: string) => void): () => void {
    this.nativeListeners.add(listener);
    return () => { this.nativeListeners.delete(listener); };
  }

  onQuota(listener: (quota: HarnessQuotaUpdate) => void): () => void {
    if (!this.closed) this.quotaListeners.add(listener);
    return () => { this.quotaListeners.delete(listener); };
  }

  private emitQuota(quota: HarnessQuotaUpdate): void {
    for (const listener of this.quotaListeners) {
      try { listener(quota); } catch {}
    }
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private pauseIdleTimers(): void {
    this.idleRescanRequested = false;
    this.idleSettleAttempts = 0;
    if (this.idleDebounceTimer) {
      clearTimeout(this.idleDebounceTimer);
      this.idleDebounceTimer = undefined;
    }
    if (this.idleSettleTimer) {
      clearTimeout(this.idleSettleTimer);
      this.idleSettleTimer = undefined;
    }
  }

  private closeIdleWatcher(): void {
    this.pauseIdleTimers();
    if (this.idleWatcher) {
      try { this.idleWatcher.close(); } catch {}
      this.idleWatcher = undefined;
    }
    this.idleWatchedDir = undefined;
  }

  private ensureIdleWatch(baselineIfUnset: boolean): void {
    const conversationId = this._nativeSessionId;
    if (this.closed || !conversationId) return;
    let file: string;
    try {
      file = transcriptFile(conversationId, this.transcriptDir);
    } catch {
      return;
    }
    if (baselineIfUnset || this.lastSyncedFile === undefined) {
      const end = transcriptEndOffsetSync(file);
      if (end !== undefined) {
        this.lastSyncedFile = file;
        this.lastSyncedOffset = end;
      }
    }
    const logsDir = dirname(file);
    if (this.idleWatcher && this.idleWatchedDir === logsDir) return;
    this.closeIdleWatcher();
    try {
      const watcher = watch(logsDir, { persistent: false }, (_eventType, filename) => {
        if (this.closed || this.activeTurnSteers) return;
        if (filename && filename !== "transcript.jsonl" && filename !== "transcript_full.jsonl") return;
        this.scheduleIdleScan();
      });
      watcher.on("error", () => {
        if (this.idleWatcher === watcher) this.closeIdleWatcher();
      });
      this.idleWatcher = watcher;
      this.idleWatchedDir = logsDir;
    } catch {
      // Logs directory may not exist yet for a newly attached/mocked session.
    }
  }

  private scheduleIdleScan(): void {
    if (this.closed || this.activeTurnSteers) return;
    if (this.idleSettleTimer) {
      clearTimeout(this.idleSettleTimer);
      this.idleSettleTimer = undefined;
    }
    this.idleSettleAttempts = 0;
    if (this.idleDebounceTimer) clearTimeout(this.idleDebounceTimer);
    const debounceMs = Math.min(150, Math.max(10, this.pollIntervalMs));
    this.idleDebounceTimer = setTimeout(() => {
      this.idleDebounceTimer = undefined;
      this.triggerIdleScan();
    }, debounceMs);
    this.idleDebounceTimer.unref();
  }

  private scheduleIdleSettle(): void {
    if (this.closed || this.activeTurnSteers || this.idleSettleTimer || this.idleSettleAttempts >= IDLE_SETTLE_MAX_ATTEMPTS) {
      return;
    }
    this.idleSettleAttempts += 1;
    this.idleSettleTimer = setTimeout(() => {
      this.idleSettleTimer = undefined;
      this.triggerIdleScan();
    }, Math.max(10, this.pollIntervalMs));
    this.idleSettleTimer.unref();
  }

  private triggerIdleScan(): void {
    if (this.closed || this.activeTurnSteers) return;
    if (this.idleScanPromise) {
      this.idleRescanRequested = true;
      return;
    }
    const scan = this.scanIdleTranscript().catch(() => undefined).finally(() => {
      if (this.idleScanPromise === scan) this.idleScanPromise = undefined;
      if (this.idleRescanRequested && !this.closed && !this.activeTurnSteers) {
        this.idleRescanRequested = false;
        this.scheduleIdleScan();
      }
    });
    this.idleScanPromise = scan;
  }

  private emitAsyncReply(conversationId: string, turn: AsyncCallbackTurn, nextOffset: number): void {
    this.lastSyncedOffset = Math.max(this.lastSyncedOffset, nextOffset);
    const text = turn.text?.trim();
    if (!text) return;
    const replyId = `ag-async:${conversationId}:${turn.startOffset}`;
    if (this.emittedAsyncReplyIds.has(replyId)) return;
    this.emittedAsyncReplyIds.add(replyId);
    if (this.emittedAsyncReplyIds.size > 500) {
      const oldest = this.emittedAsyncReplyIds.values().next().value;
      if (oldest !== undefined) this.emittedAsyncReplyIds.delete(oldest);
    }
    if (turn.metrics) {
      this.lastMetrics = mergeAntigravityMetrics(this.lastMetrics, turn.metrics);
      if (turn.metrics.tokensPerSec === undefined) this.lastMetrics = stripSpeed(this.lastMetrics);
    }
    this.emit({
      type: "async-reply",
      replyId,
      text,
      ...(turn.servedModel ? { servedModel: turn.servedModel } : {}),
      ...(turn.metrics ? { metrics: this.lastMetrics ?? turn.metrics } : {}),
    });
  }

  private async scanIdleTranscript(): Promise<void> {
    const conversationId = this._nativeSessionId;
    if (this.closed || this.activeTurnSteers || !conversationId) return;
    let currentFile: string;
    try {
      currentFile = transcriptFile(conversationId, this.transcriptDir);
    } catch {
      return;
    }
    if (this.lastSyncedFile !== currentFile) {
      const end = transcriptEndOffsetSync(currentFile);
      if (end !== undefined) {
        this.lastSyncedFile = currentFile;
        this.lastSyncedOffset = end;
      }
      return;
    }
    const scan = await readAsyncCallbackTurns(currentFile, this.lastSyncedOffset);
    if (this.closed || this.activeTurnSteers || this._nativeSessionId !== conversationId || this.lastSyncedFile !== currentFile) {
      return;
    }
    if (scan.shrank) {
      this.lastSyncedOffset = scan.safeSkipOffset;
      return;
    }
    if (scan.turns.length === 0) {
      if (scan.safeSkipOffset > this.lastSyncedOffset) this.lastSyncedOffset = scan.safeSkipOffset;
      return;
    }
    let hasUnsettledTrailing = false;
    let allConsumed = true;
    for (const turn of scan.turns) {
      if (turn.sealed) {
        if (turn.text) this.emitAsyncReply(conversationId, turn, turn.endOffset);
        else this.lastSyncedOffset = Math.max(this.lastSyncedOffset, turn.endOffset);
        continue;
      }
      if (!turn.text) {
        allConsumed = false;
        break;
      }
      if (!this.host.connected) {
        allConsumed = false;
        break;
      }
      const { state } = await this.observeRunState(conversationId);
      if (this.closed || this.activeTurnSteers || this._nativeSessionId !== conversationId || this.lastSyncedFile !== currentFile) {
        return;
      }
      if (state === "RUN_STATE_IDLE") {
        const latestEnd = transcriptEndOffsetSync(currentFile);
        if (latestEnd !== undefined && latestEnd > scan.size) {
          this.idleRescanRequested = true;
          return;
        }
        this.idleSettleAttempts = 0;
        this.emitAsyncReply(conversationId, turn, turn.endOffset);
      } else {
        allConsumed = false;
        if (turn.strictDone && (state === "RUN_STATE_RUNNING" || state === "RUN_STATE_CANCELLING")) {
          hasUnsettledTrailing = true;
        }
      }
      break;
    }
    if (allConsumed && scan.safeSkipOffset > this.lastSyncedOffset) {
      this.lastSyncedOffset = scan.safeSkipOffset;
    }
    if (hasUnsettledTrailing) this.scheduleIdleSettle();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeIdleWatcher();
    this.steerAbort.abort();
    this.activeQuestionWatch?.clear();
    this.activeQuestionWatch = undefined;
    this.flushMetrics();
    this.nativeListeners.clear();
    this.quotaListeners.clear();
    if (this._nativeSessionId) this.host.unregisterMcp(this._nativeSessionId, this.mcpProxy?.serverName);
    if (this.mcpProxy) {
      this.host.untrackMcpProxy(this.mcpProxy);
      await this.mcpProxy.close().catch(() => {});
    }
    await Promise.all([...this.activeSteerWatchers, ...(this.idleScanPromise ? [this.idleScanPromise] : [])]);
    this.emit({ type: "session-closed" });
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {}
    }
  }
}
