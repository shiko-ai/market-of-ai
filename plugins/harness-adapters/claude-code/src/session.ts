import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";
import {
  HARNESS_STEER_REASONS,
  conflict,
  failedPrecondition,
  invalidArgument,
  timeoutError,
  unavailable,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessImageAttachment,
  type HarnessNativeCommand,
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
import { SerialQueue, stopOwned, type LineTransport } from "@vortex-of-ai/ai-tide-core";
import { buildSessionMetrics, cachedFileSize, mergeSessionMetrics } from "@vortex-of-ai/ai-tide-core/adapter";
import { CLAUDE_TARGET_ID } from "./location.js";
import { ClaudeQuotaTracker } from "./quota.js";
import {
  ClaudeTurnStream,
  asRecord,
  asString,
  claudeContextWindow,
  extractClaudeModelWindows,
  extractClaudeUsage,
  findClaudeTranscriptFile,
  readClaudeHistory,
  preserveClaudeHistory,
  type ClaudeUsageSample,
} from "./transcript.js";

const METRICS_THROTTLE_MS = 500;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BASE64_CHARS = 4_718_592;

type ImageBlock = { type: "image"; source: { type: "base64"; media_type: HarnessImageAttachment["mimeType"]; data: string } };

async function imageBlocks(attachments: HarnessImageAttachment[]): Promise<ImageBlock[]> {
  const blocks: ImageBlock[] = [];
  let remaining = MAX_IMAGE_BASE64_CHARS;
  for (const { path, mimeType } of attachments) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) continue;
    try {
      const info = await file.stat(), encodedLength = 4 * Math.ceil(info.size / 3);
      if (!info.isFile() || info.size < 1 || info.size > MAX_IMAGE_BYTES || encodedLength > remaining) continue;
      const buffer = Buffer.allocUnsafe(info.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== buffer.length) continue;
      blocks.push({ type: "image", source: { type: "base64", media_type: mimeType, data: buffer.toString("base64") } });
      remaining -= encodedLength;
    } catch {
      // The user text already contains the path fallback.
    } finally {
      await file.close().catch(() => undefined);
    }
  }
  return blocks;
}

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

interface PendingTurn {
  messageId: string;
  text: string;
  servedModel?: string;
  resolve: (result: HarnessTurnResult) => void;
  reject: (error: Error) => void;
  writing?: Promise<void>;
  signalCleanup?: () => void;
  sawStepContext?: boolean;
  turnSawTool?: boolean;
  turnStreamSpeed?: number;
  prevMetrics?: HarnessSessionMetrics;
}

const UNVERIFIED_STEER = {
  accepted: false,
  outcome: "unverified",
  reason: HARNESS_STEER_REASONS.UNVERIFIED,
} as const;

export class ClaudeStreamSession implements HarnessSession {
  readonly id: string;
  readonly targetId = CLAUDE_TARGET_ID;
  nativeSessionId: string;

  private readonly child: ChildProcess;
  private readonly transport: LineTransport;
  private readonly configDir: string;
  private readonly tempDir: string;
  private readonly historyDir?: string;
  private readonly readFileSize = cachedFileSize(
    () => findClaudeTranscriptFile(this.configDir, this.nativeSessionId, this.historyDir), () => this.nativeSessionId,
  );
  private readonly isGateway: boolean;
  private readonly quota = new ClaudeQuotaTracker();
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly quotaListeners = new Set<(quota: HarnessQuotaUpdate) => void>();
  private readonly turnStream = new ClaudeTurnStream(
    (event) => {
      if (event.type === "tool-update") (this.pendingTurn ?? this.followUp).turnSawTool = true;
      this.emit(event);
    },
    (info) => this.handleStepUsage(info),
  );

  private pendingTurn: PendingTurn | null = null;
  private readonly pendingSteers = new Map<string, (result: HarnessSteerResult) => void>();
  private readonly writtenSteers = new Set<string>();
  private readonly inflightSteers = new Set<string>();
  private readonly activeSteers = new Set<string>();
  private readonly pendingControls = new Map<string, { targetId?: string; settle: (error?: unknown) => void }>();
  private followUp: { text: string; servedModel?: string; sawStepContext?: boolean; turnSawTool?: boolean; turnStreamSpeed?: number; prevMetrics?: HarnessSessionMetrics } = { text: "" };
  private readonly nativeContextWindows = new Map<string, number>();
  private servedModel?: string;
  private lastMetrics?: HarnessSessionMetrics;
  private lastMetricsEmitAt = 0;
  private metricsDirty = false;
  private metricsTimer?: NodeJS.Timeout;
  private metricsPendingMessageId?: string;
  private closed = false;
  private commands?: readonly HarnessNativeCommand[];
  private resolveReady!: () => void;
  private readonly ready = new Promise<void>((resolve) => { this.resolveReady = resolve; });
  private closing?: Promise<void>;
  private readonly historyWrites = new SerialQueue();

  constructor(params: {
    child: ChildProcess;
    transport: LineTransport;
    nativeSessionId: string;
    configDir: string;
    tempDir: string;
    historyDir?: string;
    isGateway?: boolean;
  }) {
    this.id = `claude-${randomUUID()}`;
    this.child = params.child;
    this.transport = params.transport;
    this.nativeSessionId = params.nativeSessionId;
    this.configDir = params.configDir;
    this.tempDir = params.tempDir;
    this.historyDir = params.historyDir;
    this.isGateway = params.isGateway ?? false;

    this.transport.onMessage((raw) => this.handleMessage(raw));
    this.transport.onClose((error) => {
      const reason = error?.message
        ? `Claude Code stream closed: ${error.message}`
        : "Claude Code stream closed.";
      this.terminate(reason);
    });
    this.child.once("exit", (code, signal) => {
      const reason = `Claude Code process exited (code=${String(code)}, signal=${String(signal)})`;
      this.terminate(reason);
    });
  }

  async waitReady(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.ready, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs).unref(); })]);
    } finally {
      clearTimeout(timer);
    }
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
    const messageId = this.pendingTurn?.messageId ?? this.metricsPendingMessageId;
    this.clearMetricsThrottle();
    this.lastMetricsEmitAt = Date.now();
    this.emit({ type: "metrics", messageId, metrics: this.lastMetrics });
  }

  private handleStepUsage(info: { model?: string; usage: ClaudeUsageSample; streamDurationMs?: number }): void {
    const model = info.model ?? this.servedModel;
    if (model) this.servedModel = model;
    const target = this.pendingTurn ?? this.followUp;
    if (info.usage.inputTokens !== undefined || info.usage.cacheReadTokens !== undefined || info.usage.cacheWriteTokens !== undefined) {
      target.sawStepContext = true;
    }
    const nativeWin = model ? claudeContextWindow(this.nativeContextWindows, model) : undefined;
    const patch = buildSessionMetrics({
      model,
      inputTokens: info.usage.inputTokens,
      cacheReadTokens: info.usage.cacheReadTokens,
      cacheWriteTokens: info.usage.cacheWriteTokens,
      cacheAccounting: "separate",
      contextWindowTokens: nativeWin,
      outputTokens: info.usage.outputTokens,
      reasoningAccounting: "included",
      durationMs: info.streamDurationMs,
      speedBasis: info.streamDurationMs !== undefined ? "stream" : undefined,
    });
    if (!patch) return;
    if (patch.tokensPerSec !== undefined) target.turnStreamSpeed = patch.tokensPerSec;
    this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, nativeWin !== undefined ? "native" : "static");
    if (!this.lastMetrics) return;
    this.metricsDirty = true;
    this.metricsPendingMessageId = this.pendingTurn?.messageId ?? this.activeSteers.values().next().value;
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

  private terminate(reason: string): void {
    this.resolveReady();
    if (this.closed) return;
    this.closed = true;
    if (this.pendingTurn) this.lastMetrics = rollbackSpeed(this.lastMetrics, this.pendingTurn.prevMetrics);
    this.flushMetrics();
    this.transport.close();
    this.clearPending(reason);
    void this.closeResources().catch(() => undefined).then(() => this.emit({ type: "session-closed", reason }));
  }

  private closeResources(): Promise<void> {
    return this.closing ??= (async () => {
      try {
        if (await stopOwned(this.child)) await this.saveHistory(true);
      } finally {
        await rm(this.tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    })();
  }

  private saveHistory(removeSource: boolean) {
    const historyDir = this.historyDir;
    if (historyDir) return this.historyWrites.run(() =>
      preserveClaudeHistory(this.configDir, historyDir, this.nativeSessionId, removeSource)).catch(() => undefined);
  }

  private isBusy(): boolean {
    return Boolean(this.pendingTurn || this.inflightSteers.size || this.pendingSteers.size);
  }

  async status(): Promise<HarnessSessionStatus> {
    const metrics = this.lastMetrics ? { metrics: this.lastMetrics } : {};
    if (this.closed) {
      return { state: "exited", nativeSessionId: this.nativeSessionId, ...metrics };
    }
    return {
      state: this.isBusy() ? "running" : "idle",
      nativeSessionId: this.nativeSessionId,
      ...(this.commands && { availableCommands: this.commands }),
      ...metrics,
    };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    if (this.closed) {
      throw unavailable("Claude session is closed.");
    }
    if (this.isBusy()) {
      throw conflict("Claude session already has an active turn in progress.");
    }

    const messageId = options.messageId ?? randomUUID();
    this.quota.resetTurn();
    this.turnStream.reset();
    const result = await new Promise<HarnessTurnResult>((resolveTurn, rejectTurn) => {
      const pending: PendingTurn = {
        messageId,
        text: "",
        prevMetrics: this.lastMetrics,
        resolve: resolveTurn,
        reject: rejectTurn,
      };
      this.pendingTurn = pending;

      if (options.signal) {
        const onAbort = () => {
          if (this.pendingTurn !== pending) return;
          this.lastMetrics = rollbackSpeed(this.lastMetrics, pending.prevMetrics);
          this.pendingTurn = null;
          pending.signalCleanup?.();
          void this.close().catch(() => {});
          rejectTurn(new Error("Turn aborted."));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.signalCleanup = () => options.signal?.removeEventListener("abort", onAbort);
      }

      const failWrite = (error: unknown) => {
        if (this.pendingTurn === pending) {
          this.pendingTurn = null;
          pending.signalCleanup?.();
        }
        rejectTurn(error instanceof Error ? error : new Error(String(error)));
      };
      try {
        const writing = this.sendUserMessage(messageId, trimmed, options.attachments);
        if (writing) pending.writing = writing.catch(failWrite).finally(() => { pending.writing = undefined; });
      } catch (error) {
        failWrite(error);
      }
    });
    if (!this.closed) await this.saveHistory(false);
    return result;
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    const { signal } = options;
    signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    const pending = this.pendingTurn;
    if (pending?.writing) await pending.writing;
    signal?.throwIfAborted();
    if (this.closed || !this.isBusy() || (pending && this.pendingTurn !== pending)) {
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED };
    }

    const messageId = options.messageId ?? randomUUID();
    if (
      messageId === this.pendingTurn?.messageId ||
      this.pendingSteers.has(messageId) ||
      this.inflightSteers.has(messageId) ||
      this.writtenSteers.has(messageId)
    ) {
      throw conflict("Claude session already has this message in progress.");
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.pendingSteers.delete(messageId);
        clearTimeout(timer);
        signal?.removeEventListener("abort", unverified);
      };
      const settle = (result: HarnessSteerResult) => {
        cleanup();
        resolve(result);
      };
      const unverified = () => settle(UNVERIFIED_STEER);
      const timer = setTimeout(unverified, 5_000);
      timer.unref?.();
      this.pendingSteers.set(messageId, settle);
      signal?.addEventListener("abort", unverified, { once: true });
      try {
        this.sendUserMessage(messageId, trimmed);
        this.writtenSteers.add(messageId);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  async interrupt(): Promise<void> {
    const pending = this.pendingTurn;
    if (pending?.writing) await pending.writing;
    if (this.closed || !this.isBusy() || (pending && this.pendingTurn !== pending)) return;
    const requestId = randomUUID();
    const targetId =
      this.pendingTurn?.messageId ??
      this.activeSteers.values().next().value ??
      this.inflightSteers.values().next().value;
    return new Promise((resolve, reject) => {
      const settle = (error?: unknown) => {
        this.pendingControls.delete(requestId);
        clearTimeout(timer);
        if (error === undefined) resolve();
        else reject(error);
      };
      const timer = setTimeout(() => settle(timeoutError("Claude Code interrupt timed out.")), 10_000);
      timer.unref?.();
      this.pendingControls.set(requestId, { targetId, settle });
      try {
        this.transport.send({ type: "control_request", request_id: requestId, request: { subtype: "interrupt" } });
      } catch (error) {
        settle(error);
      }
    });
  }

  private sendUserMessage(messageId: string, text: string, attachments?: HarnessImageAttachment[]): void | Promise<void> {
    const write = (images: ImageBlock[] = []) => this.transport.send({
      type: "user",
      uuid: messageId,
      session_id: this.nativeSessionId,
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text }, ...images] },
    });
    if (!attachments?.length) return write();
    const pending = this.pendingTurn;
    return imageBlocks(attachments).then(images => {
      if (!this.closed && this.pendingTurn === pending) write(images);
    });
  }

  history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    return readClaudeHistory(this.configDir, this.nativeSessionId, options, this.historyDir);
  }

  async fileSize(): Promise<number | null> {
    return this.closed ? null : this.readFileSize();
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onQuota(listener: (quota: HarnessQuotaUpdate) => void): () => void {
    this.quotaListeners.add(listener);
    return () => { this.quotaListeners.delete(listener); };
  }

  private emitQuota(quota: HarnessQuotaUpdate): void {
    for (const listener of this.quotaListeners) {
      try { listener(quota); } catch {}
    }
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      if (this.pendingTurn) this.lastMetrics = rollbackSpeed(this.lastMetrics, this.pendingTurn.prevMetrics);
      this.flushMetrics();
      this.clearPending("Claude session is closed.");
      this.transport.close();
    }
    await this.closeResources();
  }

  private clearPending(reason: string): void {
    this.turnStream.reset();
    const error = unavailable(reason);
    const turn = this.pendingTurn;
    this.pendingTurn = null;
    turn?.signalCleanup?.();
    turn?.reject(error);
    this.writtenSteers.clear();
    this.inflightSteers.clear();
    this.activeSteers.clear();
    this.followUp = { text: "" };
    for (const settle of [...this.pendingSteers.values()]) settle(UNVERIFIED_STEER);
    for (const control of [...this.pendingControls.values()]) control.settle(error);
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {}
    }
  }

  private handleMessage(raw: unknown): void {
    const msg = asRecord(raw);
    if (!msg) return;

    const sessionId = asString(msg.session_id);
    if (msg.type === "system" && msg.subtype === "init") {
      if (sessionId) this.nativeSessionId = sessionId;
      const initModel = asString(msg.model);
      if (initModel) this.servedModel = initModel;
      if (Array.isArray(msg.slash_commands)) {
        const skills = Array.isArray(msg.skills) ? new Set(msg.skills) : undefined;
        const commands: HarnessNativeCommand[] = [];
        for (const raw of msg.slash_commands) {
          const name = asString(raw)?.replace(/^\//, "");
          if (!name || /[\s/]/.test(name)) continue;
          commands.push({ name, dispatch: "prompt", ...(skills?.has(name) && { source: "skill" }) });
        }
        this.commands = commands;
        this.emit({ type: "commands", commands });
      }
      this.resolveReady();
      return;
    }

    if (msg.type === "system" && msg.subtype === "compact_boundary") {
      const { contextUsedTokens: _used, contextPercent: _percent, ...metrics } = this.lastMetrics ?? {};
      const messageId = this.pendingTurn?.messageId;
      this.clearMetricsThrottle();
      this.lastMetrics = { ...metrics, updatedAt: new Date().toISOString() };
      this.emit({ type: "metrics", messageId, metrics: this.lastMetrics, resetContext: true });
      this.emit({ type: "notice", level: "info", text: "原生会话已压缩。", messageId });
      return;
    }

    if (msg.type === "control_response") {
      const response = asRecord(msg.response);
      const requestId = asString(response?.request_id);
      const control = requestId ? this.pendingControls.get(requestId) : undefined;
      if (response && control) {
        if (response.subtype !== "success") {
          control.settle(failedPrecondition(asString(response.error) ?? "Claude Code interrupt failed."));
        } else {
          const payload = asRecord(response.response);
          const stillQueued = Array.isArray(payload?.still_queued)
            ? payload.still_queued.filter((id): id is string => typeof id === "string")
            : [];
          if (control.targetId && stillQueued.includes(control.targetId)) {
            control.settle(
              failedPrecondition("Claude Code turn is still queued and was not interrupted.", {
                code: "INTERRUPT_STILL_QUEUED",
                messageId: control.targetId,
              }),
            );
          } else {
            control.settle();
          }
        }
      }
      return;
    }

    if (msg.type === "command_lifecycle") {
      const messageId = asString(msg.command_uuid);
      if (!messageId) return;
      if (msg.state === "queued" || msg.state === "started") {
        this.acknowledgeSteer(messageId, msg.state === "queued" ? "queued" : "native");
      } else if (msg.state === "completed" || msg.state === "cancelled") {
        const activeSteer = this.activeSteers.values().next().value ?? this.inflightSteers.values().next().value;
        if (!this.pendingTurn && messageId === activeSteer) this.turnStream.reset();
        this.pendingSteers.get(messageId)?.({ accepted: true, mode: "native" });
        this.inflightSteers.delete(messageId);
        this.activeSteers.delete(messageId);
        this.writtenSteers.delete(messageId);
      }
      return;
    }

    if (msg.type === "user" && msg.isReplay === true) {
      const messageId = asString(msg.uuid);
      if (messageId) this.acknowledgeSteer(messageId, "native");
      return;
    }

    if (msg.type === "result") {
      this.handleResult(msg);
      return;
    }

    if (msg.type === "rate_limit_event") {
      if (!this.isGateway) {
        const quota = this.quota.consumeRateLimitEvent(msg);
        if (quota) this.emitQuota(quota);
      }
      return;
    }
    if (!this.isGateway && msg.type === "assistant" && msg.error === "rate_limit") {
      const quota = this.quota.consumeRateLimitError(msg);
      if (quota) this.emitQuota(quota);
    }

    const pending = this.pendingTurn;
    const activeSteerId = this.activeSteers.values().next().value;
    const messageId = pending?.messageId ?? activeSteerId ?? this.inflightSteers.values().next().value;
    if (!messageId) return;

    this.turnStream.consume(msg, messageId, pending ?? this.followUp);
  }

  private acknowledgeSteer(messageId: string, mode: "queued" | "native"): void {
    if (messageId === this.pendingTurn?.messageId || !this.writtenSteers.has(messageId)) return;
    this.inflightSteers.add(messageId);
    if (mode === "native") this.activeSteers.add(messageId);
    this.pendingSteers.get(messageId)?.({ accepted: true, mode });
  }

  private handleResult(msg: Record<string, unknown>): void {
    const pending = this.pendingTurn;
    const activeId = pending?.messageId ?? this.activeSteers.values().next().value ?? this.inflightSteers.values().next().value;
    const idSet = new Set<string>();
    if (Array.isArray(msg.user_message_uuids)) {
      for (const id of msg.user_message_uuids) {
        if (typeof id === "string" && id.trim()) idSet.add(id.trim());
      }
    }
    const resultId = asString(msg.user_message_uuid);
    if (resultId) idSet.add(resultId);
    const ids = [...idSet];

    for (const id of ids) {
      if (this.pendingSteers.has(id)) {
        this.pendingSteers.get(id)?.({ accepted: true, mode: "native" });
      }
    }

    const hasIds = ids.length > 0;
    const matchesPending = Boolean(pending && (!hasIds || idSet.has(pending.messageId)));
    const messageId = matchesPending
      ? pending!.messageId
      : hasIds
        ? ids.find((id) => this.writtenSteers.has(id) || this.inflightSteers.has(id) || this.activeSteers.has(id))
        : this.activeSteers.values().next().value ?? this.inflightSteers.values().next().value;

    if (hasIds) {
      for (const id of ids) {
        this.inflightSteers.delete(id);
        this.activeSteers.delete(id);
        this.writtenSteers.delete(id);
      }
    } else {
      for (const id of this.activeSteers) {
        this.inflightSteers.delete(id);
        this.writtenSteers.delete(id);
      }
      this.activeSteers.clear();
      if (!matchesPending && messageId) {
        this.inflightSteers.delete(messageId);
        this.writtenSteers.delete(messageId);
      }
    }
    if (!messageId) return;
    const subtype = asString(msg.subtype);
    const isError = msg.is_error === true || (subtype !== null && subtype !== "success");
    const evidence = !isError && messageId === activeId && idSet.size <= 1
      ? this.turnStream.terminalEvidence(msg) : {};
    if (messageId === activeId || !this.isBusy()) this.turnStream.reset();

    const settledTurn = matchesPending ? pending : null;
    if (settledTurn) {
      this.pendingTurn = null;
      settledTurn.signalCleanup?.();
    }
    const followUpBuffer = settledTurn ? null : this.followUp;
    if (!settledTurn) this.followUp = { text: "", prevMetrics: this.lastMetrics };

    const resultText = typeof msg.result === "string" ? msg.result.trim() : "";
    const text = (settledTurn?.text || followUpBuffer?.text) || resultText;
    const turnModel = settledTurn?.servedModel ?? followUpBuffer?.servedModel;
    const servedModel = turnModel ?? this.servedModel;
    const observedModel = !isError ? turnModel : undefined;
    const errorText = !isError ? undefined
      : asString(msg.terminal_reason)?.startsWith("aborted_") ? "Turn interrupted."
      : resultText || subtype || "Claude Code turn failed.";
    if (!this.isGateway && errorText) {
      const quota = this.quota.consumeRateLimitError(msg, errorText);
      if (quota) this.emitQuota(quota);
    }
    this.quota.resetTurn();

    const modelWindows = extractClaudeModelWindows(msg);
    for (const [m, w] of modelWindows) this.nativeContextWindows.set(m, w);
    const nativeWindow = servedModel
      ? claudeContextWindow(this.nativeContextWindows, servedModel)
      : (modelWindows.size === 1 ? modelWindows.values().next().value : undefined);

    if (errorText) {
      this.lastMetrics = rollbackSpeed(this.lastMetrics, (settledTurn ?? followUpBuffer)?.prevMetrics);
      this.flushMetrics();
    } else {
      const turnState = settledTurn ?? followUpBuffer;
      const resultUsage = extractClaudeUsage(msg.usage);
      const durationApiMs = typeof msg.duration_api_ms === "number" && Number.isFinite(msg.duration_api_ms) && msg.duration_api_ms > 0
        ? msg.duration_api_ms
        : undefined;
      const useFallbackTurnSpeed = turnState?.turnStreamSpeed === undefined && durationApiMs !== undefined;
      const useResultContext = !turnState?.sawStepContext && !turnState?.turnSawTool && resultUsage !== undefined;
      const patch = buildSessionMetrics({
        model: servedModel,
        ...(useResultContext
          ? {
              inputTokens: resultUsage.inputTokens,
              cacheReadTokens: resultUsage.cacheReadTokens,
              cacheWriteTokens: resultUsage.cacheWriteTokens,
              cacheAccounting: "separate",
            }
          : {}),
        contextWindowTokens: nativeWindow,
        ...(useFallbackTurnSpeed
          ? {
              outputTokens: resultUsage?.outputTokens,
              reasoningAccounting: "included",
              durationMs: durationApiMs,
              speedBasis: "turn",
            }
          : {}),
      });
      this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, nativeWindow !== undefined ? "native" : "static");
      if (turnState?.turnStreamSpeed === undefined && patch?.tokensPerSec === undefined) {
        this.lastMetrics = stripSpeed(this.lastMetrics);
      }
      this.clearMetricsThrottle();
    }

    if (Array.isArray(msg.permission_denials) && msg.permission_denials.length) {
      const denied = msg.permission_denials.flatMap((entry) => {
        const denial = asRecord(entry);
        const name = asString(denial?.tool_name), reason = asString(denial?.reason) ?? asString(denial?.message);
        if (!name) return reason ? [reason] : [];
        return [reason ? `${name}（${reason}）` : name];
      });
      const text = denied.length ? `Claude Code 拒绝了工具权限（${denied.join("、")}）。` : "Claude Code 拒绝了工具权限。";
      this.emit({ type: "notice", messageId, level: "warn", text });
    }

    const result: HarnessTurnResult = {
      messageId,
      nativeSessionId: this.nativeSessionId,
      accepted: true,
      complete: !isError,
      ...evidence,
      ...(text && !isError ? { text } : {}),
      ...(servedModel ? { servedModel } : {}),
      ...(observedModel ? { observedModel } : {}),
      ...(errorText ? { error: errorText } : this.lastMetrics ? { metrics: this.lastMetrics } : {}),
    };
    if (errorText) this.emit({ type: "turn-failed", messageId, error: errorText });
    else this.emit({ type: "turn-completed", result });
    settledTurn?.resolve(result);
  }
}
