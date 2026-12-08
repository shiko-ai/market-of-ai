import { buildSessionMetrics, cachedFileSize, mergeSessionMetrics, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { codexHistoryHome, codexRolloutOffset, codexTurnModels, findCodexRolloutFile, readCodexRollout, threadMessages } from "./history.js";
import { rolloutStartOffset } from "./turn-models.js";
import { codexTurnEvidence } from "./turn-evidence.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  HARNESS_STEER_REASONS,
  conflict,
  failedPrecondition,
  invalidArgument,
  notSupported,
  unavailable,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessImageAttachment,
  type HarnessLaunchPlan,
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
import { JsonRpcPeer, stopOwned } from "@vortex-of-ai/ai-tide-core";
import { CODEX_TARGET_ID } from "./location.js";
import {
  CODEX_EXPERIMENTAL_API,
  asRecord,
  asString,
  isActiveWriterError,
  resumeCodexThread,
  spawnCodexAppServer,
  type AppServerConn,
} from "./app-server.js";
import { queueCodexMessage, readQueuedTurn } from "./desktop-queue.js";
import { hasOuterWriteBoundary } from "./launch.js";
import { handleTurnNotification, type PendingTurn } from "./turn-events.js";
import { parseCodexRateLimits, readCodexOfflineQuota } from "./quota.js";

const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted"]);
const METRICS_THROTTLE_MS = 500;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const nonNeg = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

async function localImageInputs(attachments: HarnessImageAttachment[]) {
  const images = await Promise.all(attachments.map(async ({ path }) => {
    const info = await lstat(path).catch(() => undefined);
    if (info?.isFile() && info.size > 0 && info.size <= MAX_IMAGE_BYTES) return { type: "localImage", path } as const;
  }));
  return images.filter((image) => image !== undefined);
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

function resolveEffectiveSandboxOverride(raw: Record<string, unknown> | null): string | undefined {
  const config = asRecord(raw?.config);
  const layers = Array.isArray(raw?.layers) ? raw.layers : null;
  if (layers && layers.length > 0) {
    for (const entry of layers) {
      const layer = asRecord(entry);
      if (!layer || layer.disabledReason != null) continue;
      const layerConfig = asRecord(layer.config);
      if (!layerConfig) continue;
      // Within the same layer, named default_permissions takes precedence over legacy sandbox_mode.
      // Across layers, higher-precedence layers come first in config/read({ includeLayers: true }).
      if (asString(layerConfig.default_permissions)) return undefined;
      const sandboxMode = asString(layerConfig.sandbox_mode);
      if (sandboxMode) return sandboxMode;
    }
    return undefined;
  }
  if (asString(config?.default_permissions)) return undefined;
  return asString(config?.sandbox_mode) ?? undefined;
}

async function readCodexPermissionOverrides(
  peer: JsonRpcPeer,
  cwd: string,
  baseConfig?: Record<string, unknown>,
  timeoutMs?: number,
  experimentalApi = CODEX_EXPERIMENTAL_API,
): Promise<Record<string, unknown>> {
  try {
    const raw = asRecord(
      await peer.call("config/read", { cwd, includeLayers: true }, Math.min(timeoutMs ?? 5_000, 5_000)),
    );
    const config = asRecord(raw?.config);
    if (!config) return {};
    const overrides: Record<string, unknown> = {};
    const approvalPolicy = config.approval_policy;
    if (asString(approvalPolicy) || (experimentalApi && asRecord(approvalPolicy))) {
      overrides.approvalPolicy = approvalPolicy;
    } else if (asRecord(approvalPolicy)) {
      // Under experimentalApi: false, passing granular via top-level approvalPolicy fails with -32600,
      // while merging it into config.approval_policy applies the granular policy cleanly.
      overrides.config = { ...(baseConfig ?? {}), approval_policy: approvalPolicy };
    }
    const sandboxMode = resolveEffectiveSandboxOverride(raw);
    if (sandboxMode) {
      overrides.sandbox = sandboxMode;
    }
    return overrides;
  } catch {
    return {};
  }
}

export class CodexAppServerSession implements HarnessSession {
  readonly id: string;
  readonly targetId = CODEX_TARGET_ID;
  readonly nativeSessionId: string;

  private conn: AppServerConn | null;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly quotaListeners = new Set<(quota: HarnessQuotaUpdate) => void>();
  private readonly launch: HarnessLaunchPlan;
  private readonly readFileSize = cachedFileSize(
    () => findCodexRolloutFile(codexHistoryHome({ env: this.launch.env }), this.nativeSessionId),
  );
  private readonly rolloutPath?: string;
  private readonly threadSettings: Record<string, unknown>;
  private readonly configuredMcpServers: ReadonlySet<string>;
  private readonly assessmentReply: boolean;
  private readonly timeoutMs?: number;
  private readonly model?: string;
  private readonly reasoningEffort?: string;
  private readonly cleanupLinks: string[];
  private readonly onCloseCleanup?: () => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly isGateway: boolean;
  private readonly explicitPermissionMode: boolean;

  private acquiringConn: Promise<AppServerConn> | null = null;
  private pendingAcquiringInterrupt = false;
  private pendingTurn: PendingTurn | null = null;
  private externalSending = false;
  private externalQueueReady: Promise<boolean> | null = null;
  private externalSteerTail = Promise.resolve();
  private threadState: "idle" | "error" = "idle";
  private threadErrorReason?: string;
  private closed = false;
  private turnSawQuota = false;
  private servedModel?: string;
  private nativeContextWindow?: number;
  private lastMetrics?: HarnessSessionMetrics;
  private lastMetricsEmitAt = 0;
  private metricsDirty = false;
  private metricsTimer?: NodeJS.Timeout;
  private metricsPendingMessageId?: string;

  constructor(params: {
    conn: AppServerConn | null;
    nativeSessionId: string;
    launch: HarnessLaunchPlan;
    threadSettings: Record<string, unknown>;
    configuredMcpServers: ReadonlySet<string>;
    assessmentReply?: boolean;
    timeoutMs?: number;
    model?: string;
    threadModel?: string;
    rolloutPath?: string;
    reasoningEffort?: string;
    cleanupLinks?: string[];
    onCloseCleanup?: () => Promise<void>;
    pollIntervalMs?: number;
    isGateway?: boolean;
    explicitPermissionMode: boolean;
  }) {
    this.id = `codex-${randomUUID()}`;
    this.conn = params.conn;
    this.nativeSessionId = params.nativeSessionId;
    this.launch = params.launch;
    this.rolloutPath = params.rolloutPath;
    this.threadSettings = params.threadSettings;
    this.configuredMcpServers = params.configuredMcpServers;
    this.assessmentReply = params.assessmentReply ?? false;
    this.timeoutMs = params.timeoutMs;
    this.model = params.model;
    this.servedModel = params.threadModel;
    this.reasoningEffort = params.reasoningEffort;
    this.cleanupLinks = params.cleanupLinks ?? [];
    this.onCloseCleanup = params.onCloseCleanup;
    this.pollIntervalMs = params.pollIntervalMs ?? 500;
    this.isGateway = params.isGateway ?? false;
    this.explicitPermissionMode = params.explicitPermissionMode;
    if (this.conn) this.attachConn(this.conn);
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

  private handleModelRerouted(model: string): void {
    if (model === this.servedModel) return;
    this.servedModel = model;
    this.nativeContextWindow = undefined;
    if (this.lastMetrics) {
      this.clearMetricsThrottle();
      this.lastMetricsEmitAt = 0;
      this.lastMetrics = mergeSessionMetrics(this.lastMetrics, { model, updatedAt: new Date().toISOString() });
      if (this.lastMetrics) this.emit({ type: "metrics", messageId: this.pendingTurn?.messageId, metrics: this.lastMetrics });
    }
  }

  private handleTokenUsage(params: Record<string, unknown>): void {
    const tokenUsage = asRecord(params.tokenUsage ?? params.token_usage);
    const last = asRecord(tokenUsage?.last ?? tokenUsage?.last_token_usage);
    if (!last) return;
    const model = asString(params.model) ?? asString(tokenUsage?.model) ?? this.servedModel ?? this.model;
    if (model && model !== this.servedModel) {
      if (this.servedModel) this.nativeContextWindow = undefined;
      this.servedModel = model;
    }
    const win = nonNeg(tokenUsage?.modelContextWindow ?? tokenUsage?.model_context_window);
    if (win && win > 0) this.nativeContextWindow = win;
    const outputTokens = nonNeg(last.outputTokens ?? last.output_tokens);
    const reasoningTokens = nonNeg(last.reasoningOutputTokens ?? last.reasoning_output_tokens ?? last.reasoningTokens ?? last.reasoning_tokens);
    const pending = this.pendingTurn;
    let durationMs: number | undefined;
    let speedBasis: "stream" | "turn" | undefined;
    if (pending && ((outputTokens ?? 0) > 0 || (reasoningTokens ?? 0) > 0)) {
      if (pending.stepFirstDeltaAt !== undefined && pending.stepLastDeltaAt !== undefined && pending.stepLastDeltaAt > pending.stepFirstDeltaAt) {
        durationMs = pending.stepLastDeltaAt - pending.stepFirstDeltaAt;
        speedBasis = "stream";
      } else {
        durationMs = Date.now() - pending.stepStartedAt;
        speedBasis = "turn";
      }
      pending.stepFirstDeltaAt = undefined;
      pending.stepLastDeltaAt = undefined;
      pending.stepStartedAt = Date.now();
    }
    const patch = buildSessionMetrics({
      model: this.servedModel,
      inputTokens: nonNeg(last.inputTokens ?? last.input_tokens),
      cacheReadTokens: nonNeg(last.cachedInputTokens ?? last.cached_input_tokens ?? last.cachedTokens ?? last.cached_tokens),
      cacheWriteTokens: nonNeg(last.cacheWriteTokens ?? last.cache_write_tokens ?? last.cacheCreationTokens ?? last.cache_creation_tokens),
      cacheAccounting: "inclusive",
      contextWindowTokens: this.nativeContextWindow,
      outputTokens,
      reasoningTokens,
      reasoningAccounting: "included",
      durationMs,
      speedBasis,
    });
    if (!patch) return;
    if (patch.tokensPerSec !== undefined && pending) pending.turnHasSpeed = true;
    this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, this.nativeContextWindow !== undefined ? "native" : "static");
    if (!this.lastMetrics) return;
    this.metricsDirty = true;
    this.metricsPendingMessageId = pending?.messageId;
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

  private attachConn(conn: AppServerConn): void {
    conn.peer.onAnyNotification((method, payload) => {
      if (this.conn === conn) handleTurnNotification(method, payload, this.nativeSessionId, this.pendingTurn,
        event => this.emit(event), (status, detail) => this.finishTurn(status, detail), () => this.interrupt(),
        params => this.handleTokenUsage(params), model => this.handleModelRerouted(model), params => {
          if (this.isGateway) return;
          const quota = parseCodexRateLimits(params);
          if (quota) this.emitQuota(quota);
        });
    });
    conn.child.once("exit", (code, signal) => {
      if (conn.releasing) return;
      void stopOwned(conn.child).catch(() => {});
      if (this.conn !== conn) return;
      this.conn = null;
      const turn = this.clearPendingTurn();
      if (turn) {
        this.lastMetrics = rollbackSpeed(this.lastMetrics, turn.prevMetrics);
        this.flushMetrics();
        const reason = `Codex app-server exited (code=${String(code)}, signal=${String(signal)})`;
        this.threadState = "error";
        this.threadErrorReason = reason;
        turn.reject(unavailable(reason));
      }
    });
  }

  private async releaseConn(target?: AppServerConn | null): Promise<void> {
    const conn = target ?? this.conn;
    if (!conn || conn.releasing) return;
    conn.releasing = true;
    if (this.conn === conn) this.conn = null;
    conn.peer.close();
    await stopOwned(conn.child).catch(() => {});
  }

  private async acquireForTurn(): Promise<AppServerConn> {
    if (this.conn && !this.conn.peer.isClosed && this.conn.child.exitCode === null) {
      return this.conn;
    }
    const { child, peer } = await spawnCodexAppServer({
      launch: this.launch,
      timeoutMs: this.timeoutMs,
      configuredMcpServers: this.configuredMcpServers,
    });
    let externalWriter = false;
    try {
      const { config, ...permissionOverrides } = this.threadSettings.approvalPolicy === "never" ? {} : await readCodexPermissionOverrides(
        peer,
        this.launch.cwd,
        asRecord(this.threadSettings.config) ?? undefined,
        this.timeoutMs,
      );
      if (hasOuterWriteBoundary(this.launch.env)) delete permissionOverrides.sandbox;
      const resumed = asRecord(await resumeCodexThread(peer, {
        ...permissionOverrides,
        ...this.threadSettings,
        ...(config !== undefined && { config }),
        threadId: this.nativeSessionId,
      }));
      const resumedModel = asString(resumed?.model) ?? asString(asRecord(resumed?.thread)?.model);
      if (resumedModel) {
        if (this.servedModel && resumedModel !== this.servedModel) this.nativeContextWindow = undefined;
        this.servedModel = resumedModel;
      }
    } catch (error) {
      if (!isActiveWriterError(error)) {
        peer.close();
        await stopOwned(child).catch(() => {});
        throw error;
      }
      if (this.isGateway || this.explicitPermissionMode || this.threadSettings.approvalPolicy === "never") {
        peer.close();
        await stopOwned(child).catch(() => {});
        throw failedPrecondition(
          "This restricted Codex thread already has an active writer and cannot use the Codex Desktop queue.",
          { code: "GATEWAY_DESKTOP_CONFLICT" },
        );
      }
      externalWriter = true;
    }
    const conn: AppServerConn = { child, peer, externalWriter };
    this.conn = conn;
    this.attachConn(conn);
    return conn;
  }

  async status(): Promise<HarnessSessionStatus> {
    const nativeSessionId = this.nativeSessionId;
    const metrics = this.lastMetrics ? { metrics: this.lastMetrics } : {};
    if (this.closed) return { state: "exited", nativeSessionId, ...metrics };
    if (this.acquiringConn || this.pendingTurn || this.externalSending) return { state: "running", nativeSessionId, ...metrics };
    return {
      state: this.threadState,
      nativeSessionId,
      ...(this.threadState === "error" && this.threadErrorReason ? { reason: this.threadErrorReason } : {}),
      ...metrics,
    };
  }

  async readQuota(): Promise<HarnessQuotaUpdate | null> {
    const conn = this.conn;
    if (this.closed || this.isGateway || !conn || conn.peer.isClosed || conn.child.exitCode !== null) return null;
    const raw = await conn.peer.call("account/rateLimits/read", {}).catch(() => null);
    if (this.closed || this.conn !== conn) return null;
    const quota = parseCodexRateLimits(raw, undefined, "adapter-query");
    if (quota) this.emitQuota(quota);
    return quota;
  }

  send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    return this.executeTurn(text, options);
  }

  async invokeCommand(name: string, args = "", options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    if (name !== "compact" && name !== "review") throw notSupported("Unknown Codex native command.");
    if (name === "compact" && args.trim()) throw invalidArgument("Codex /compact does not accept arguments.");
    return this.executeTurn(args, options, name);
  }

  private async executeTurn(text: string, options: HarnessSendOptions, command?: "compact" | "review"): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed && !command) throw invalidArgument("Message text must not be empty.");
    if (this.closed) {
      throw unavailable("Codex session is closed.");
    }
    if (this.acquiringConn || this.pendingTurn || this.externalSending) {
      throw conflict("Codex session already has an active turn in progress.");
    }

    this.pendingAcquiringInterrupt = false;
    this.turnSawQuota = false;
    const messageId = options.messageId ?? randomUUID();
    let images: Awaited<ReturnType<typeof localImageInputs>> = [];
    const acquiring = Promise.all([
      this.acquireForTurn(),
      options.attachments?.length ? localImageInputs(options.attachments) : [],
    ]).then(([conn, resolved]) => {
      images = resolved;
      return conn;
    });
    this.acquiringConn = acquiring;
    let acquired: AppServerConn | undefined;
    let settled = false;
    try {
      const conn = await acquiring;
      acquired = conn;
      options.signal?.throwIfAborted();
      if (this.closed) throw unavailable("Codex session is closed.");
      if (conn.externalWriter) {
        if (command) throw failedPrecondition("Codex Desktop currently owns the thread.", { code: "COMMAND_EXTERNAL_WRITER" });
        if (this.isGateway) {
          throw failedPrecondition(
            "This gateway Codex thread already has an active writer; gateway sessions cannot fall back to Codex Desktop queue.",
            { code: "GATEWAY_DESKTOP_CONFLICT" },
          );
        }
        const result = await this.sendViaQueue(conn.peer, trimmed, messageId, options);
        settled = true;
        return result;
      }
      const input = [{ type: "text", text: trimmed }, ...images];

      let resolveTurn!: (result: HarnessTurnResult) => void;
      let rejectTurn!: (error: Error) => void;
      const turnPromise = new Promise<HarnessTurnResult>((res, rej) => {
        resolveTurn = res;
        rejectTurn = rej;
      });
      let resolveTurnId!: PendingTurn["resolveTurnId"];
      const turnIdReady = new Promise<string | null>((resolveId) => { resolveTurnId = resolveId; });
      const pending: PendingTurn = {
        messageId,
        turnId: null,
        turnIdReady,
        resolveTurnId,
        text: "",
        stepStartedAt: Date.now(),
        prevMetrics: this.lastMetrics,
        interruptRequested: this.pendingAcquiringInterrupt,
        resolve: resolveTurn,
        reject: rejectTurn,
      };
      this.pendingAcquiringInterrupt = false;
      this.pendingTurn = pending;
      this.acquiringConn = null;
      if (options.signal) {
        const onAbort = () => {
          void this.interrupt().catch(() => undefined);
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.signalCleanup = () => options.signal?.removeEventListener("abort", onAbort);
      }
      const start = async () => {
        pending.rolloutStart = await rolloutStartOffset(codexHistoryHome({ env: this.launch.env }), this.rolloutPath);
        if (this.pendingTurn !== pending) return;
        const threadId = this.nativeSessionId;
        if (command === "compact") {
          this.emit({ type: "notice", messageId, level: "info", text: "正在压缩会话。" });
          await conn.peer.call("thread/compact/start", { threadId });
          return;
        }
        const response = asRecord(command === "review"
          ? await conn.peer.call("review/start", { threadId, delivery: "inline",
            target: trimmed ? { type: "custom", instructions: trimmed } : { type: "uncommittedChanges" } })
          : await conn.peer.call("turn/start", {
            threadId,
            input,
            ...(this.model ? { model: this.model } : {}),
            ...(this.reasoningEffort ? { effort: this.reasoningEffort } : {}),
          }));
        if (command && typeof response?.reviewThreadId === "string" && response.reviewThreadId !== threadId)
          throw unavailable("Codex review was started on another thread.");
        const turn = asRecord(response?.turn);
        const turnId = asString(turn?.id);
        const turnStatus = asString(turn?.status) ?? "inProgress";

        if (this.pendingTurn !== pending) return;
        if (turnId && !pending.turnId) pending.turnId = turnId;
        if (TERMINAL_TURN_STATUSES.has(turnStatus)) {
          this.finishTurn(turnStatus, asString(asRecord(turn?.error)?.message) ?? undefined);
        } else if (turnId) {
          pending.turnId = turnId;
          pending.resolveTurnId(turnId);
          if (pending.interruptRequested) await this.interrupt();
        } else if (!pending.turnId) {
          throw unavailable("Codex app-server did not return a turn id.");
        }
      };
      try {
        const [, result] = await Promise.all([start(), turnPromise]);
        settled = true;
        return result;
      } catch (error) {
        if (this.pendingTurn === pending) {
          this.clearPendingTurn();
          this.lastMetrics = rollbackSpeed(this.lastMetrics, pending.prevMetrics);
          this.flushMetrics();
        }
        throw error;
      }
    } finally {
      if (this.acquiringConn === acquiring) {
        this.acquiringConn = null;
        this.pendingAcquiringInterrupt = false;
      }
      // Release app-server immediately when idle so Codex Desktop never sees "This is open in another app".
      const shouldReadQuota = settled && !this.isGateway && !this.turnSawQuota && !this.closed;
      if (acquired) await this.releaseConn(acquired);
      if (shouldReadQuota && !this.closed) {
        const quota = await readCodexOfflineQuota({ environment: { env: this.launch.env }, nativeSessionId: this.nativeSessionId })
          .catch(() => null);
        if (quota && !this.closed) this.emitQuota(quota);
      }
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    const ended = { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED } as const;
    if (this.closed) return ended;
    if (this.acquiringConn) {
      const conn = await this.acquiringConn.catch(() => null);
      if (!conn || this.conn !== conn || this.closed) return ended;
    }

    const ready = this.externalQueueReady;
    if (ready) {
      const result = this.externalSteerTail.then(async () => {
        if (!(await ready) || this.externalQueueReady !== ready || this.closed) return ended;
        options.signal?.throwIfAborted();
        await queueCodexMessage(this.launch, this.nativeSessionId, trimmed, options.signal);
        return { accepted: true, mode: "queued" } as const;
      });
      this.externalSteerTail = result.then(() => undefined, () => undefined);
      return result;
    }

    const pending = this.pendingTurn;
    const conn = this.conn;
    if (!pending || !conn || conn.externalWriter) return ended;
    await pending.turnIdReady;
    const expectedTurnId = pending.turnId;
    if (!expectedTurnId || this.pendingTurn !== pending || this.conn !== conn || conn.peer.isClosed || this.closed) {
      return ended;
    }
    options.signal?.throwIfAborted();
    try {
      const result = await conn.peer.call<{ turnId?: string }>("turn/steer", {
        threadId: this.nativeSessionId,
        expectedTurnId,
        input: [{ type: "text", text: trimmed }],
        ...(options.messageId ? { clientUserMessageId: options.messageId } : {}),
      });
      return { accepted: true, mode: "native", turnId: result.turnId ?? expectedTurnId };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "no active turn to steer" || /^expected active turn id .+ but found .+$/.test(message)) {
        return ended;
      }
      throw error;
    }
  }

  async interrupt(): Promise<void> {
    if (this.closed) return;
    let acquired: AppServerConn | null = null;
    if (this.acquiringConn) {
      this.pendingAcquiringInterrupt = true;
      acquired = await this.acquiringConn.catch(() => null);
      if (this.closed) return;
    }
    if (this.externalSending || acquired?.externalWriter) {
      throw failedPrecondition("Codex Desktop owns this turn and cannot be interrupted from Shiko.", {
        code: "INTERRUPT_EXTERNAL_WRITER",
      });
    }
    const pending = this.pendingTurn;
    const peer = this.conn?.peer;
    if (!pending || !peer || peer.isClosed) return;
    pending.interruptRequested = true;
    if (!pending.turnId || pending.interruptSent) return;
    pending.interruptSent = true;
    try {
      await peer.call("turn/interrupt", { threadId: this.nativeSessionId, turnId: pending.turnId });
    } catch (error) {
      pending.interruptSent = false;
      throw error;
    }
  }

  async fileSize(): Promise<number | null> {
    return this.closed ? null : this.readFileSize();
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    if (this.closed) throw unavailable("Codex session is closed.");
    const rollout = () => readCodexRollout(codexHistoryHome({ env: this.launch.env }), this.nativeSessionId, options);
    if (this.pendingTurn || this.acquiringConn || this.externalSending || codexRolloutOffset(options.beforeId) !== undefined)
      return rollout();
    let temporary: { child: ChildProcess; peer: JsonRpcPeer } | undefined;
    try {
      const peer = this.conn && !this.conn.peer.isClosed ? this.conn.peer
        : (temporary = await spawnCodexAppServer({ launch: this.launch, timeoutMs: this.timeoutMs,
            configuredMcpServers: this.configuredMcpServers })).peer;
      const source = await peer.call("thread/read", { threadId: this.nativeSessionId, includeTurns: true });
      const thread = asRecord(asRecord(source)?.thread);
      const models = await codexTurnModels(codexHistoryHome({ env: this.launch.env }), thread?.path ?? this.rolloutPath, this.nativeSessionId);
      const messages = threadMessages(source, models.items);
      if (options.beforeId && !messages.some(({ id }) => id === options.beforeId)) return rollout();
      return pageHistory(messages, options);
    } catch {
      return rollout();
    } finally {
      if (temporary) {
        temporary.peer.close();
        await stopOwned(temporary.child).catch(() => {});
      }
    }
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
    this.turnSawQuota = true;
    for (const listener of this.quotaListeners) {
      try { listener(quota); } catch {}
    }
  }

  private async sendViaQueue(
    peer: JsonRpcPeer, text: string, messageId: string, options: HarnessSendOptions,
  ): Promise<HarnessTurnResult> {
    let resolveQueueReady!: (queued: boolean) => void;
    this.externalQueueReady = new Promise((resolveReady) => { resolveQueueReady = resolveReady; });
    this.externalSending = true;
    this.acquiringConn = null;
    try {
      const { result, interrupted } = await readQueuedTurn(peer, this.launch, this.nativeSessionId, text, messageId,
        this.pollIntervalMs, options.signal, () => this.closed, () => resolveQueueReady(true), event => this.emit(event));
      this.threadState = result.complete || interrupted ? "idle" : "error";
      this.threadErrorReason = result.complete || interrupted ? undefined : result.error;
      if (result.error) this.emit({ type: "turn-failed", messageId, error: result.error });
      else this.emit({ type: "turn-completed", result });
      return result;
    } finally {
      resolveQueueReady(false);
      this.externalQueueReady = null;
      this.externalSending = false;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const aborted = this.clearPendingTurn();
    if (aborted) {
      this.lastMetrics = rollbackSpeed(this.lastMetrics, aborted.prevMetrics);
      aborted.reject(unavailable("Codex session is closed."));
    }
    this.flushMetrics();
    try {
      await this.releaseConn();
    } finally {
      await this.onCloseCleanup?.().catch(() => undefined);
      for (const link of this.cleanupLinks) await rm(link, { force: true }).catch(() => undefined);
      this.emit({ type: "session-closed" });
    }
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private clearPendingTurn(): PendingTurn | null {
    const pending = this.pendingTurn;
    this.pendingTurn = null;
    pending?.resolveTurnId(null);
    pending?.signalCleanup?.();
    return pending;
  }

  private async finishTurn(status: string, detail?: string): Promise<void> {
    const pending = this.pendingTurn;
    if (!pending || pending.settling) return;
    pending.settling = true;
    const complete = status === "completed";
    const interrupted = status === "interrupted";
    const errorMessage = complete ? undefined : interrupted ? "Turn interrupted." : detail ?? this.pendingTurn?.error ?? "Codex turn failed.";
    this.threadState = complete || interrupted ? "idle" : "error";
    this.threadErrorReason = complete || interrupted ? undefined : errorMessage;
    let observedModel: string | undefined;
    let evidence: Awaited<ReturnType<typeof codexTurnEvidence>> = {};
    if (complete && pending.turnId) {
      const home = codexHistoryHome({ env: this.launch.env });
      evidence = await codexTurnEvidence(home, this.rolloutPath, this.nativeSessionId, pending.turnId, this.configuredMcpServers);
      if (pending.observation?.turnId === pending.turnId) {
        observedModel = pending.observation.model;
      } else {
        const models = await codexTurnModels(home, this.rolloutPath, this.nativeSessionId, pending.rolloutStart);
        observedModel = models.final.get(pending.turnId);
      }
    }
    if (this.pendingTurn !== pending) return;
    this.clearPendingTurn();

    if (errorMessage) {
      this.lastMetrics = rollbackSpeed(this.lastMetrics, pending.prevMetrics);
      this.flushMetrics();
    } else {
      if (!pending.turnHasSpeed) this.lastMetrics = stripSpeed(this.lastMetrics);
      this.clearMetricsThrottle();
    }

    const { finalAnswer, ...turnEvidence } = evidence;
    const text = this.assessmentReply && finalAnswer ? finalAnswer : pending.text;
    const result: HarnessTurnResult = {
      messageId: pending.messageId,
      nativeSessionId: this.nativeSessionId,
      ...(pending.turnId && { nativeTurnId: pending.turnId }),
      accepted: true,
      complete,
      ...(text ? { text } : {}),
      ...(this.servedModel ? { servedModel: this.servedModel } : {}),
      ...(observedModel ? { observedModel } : {}),
      ...(errorMessage ? { error: errorMessage } : this.lastMetrics ? { metrics: this.lastMetrics } : {}),
      ...turnEvidence,
    };
    if (errorMessage) {
      this.emit({ type: "turn-failed", messageId: pending.messageId, error: errorMessage });
    } else {
      this.emit({ type: "turn-completed", result });
    }
    pending.resolve(result);
  }

}
